package sample.order;

public class OrderService {
    private final OrderRepository repository;

    public OrderService(OrderRepository repository) {
        this.repository = repository;
    }

    /** 주문을 취소한다. */
    public void cancelOrder(String ordNo) {
        Order ord = repository.find(ordNo);
        if (ord == null) {
            throw new IllegalArgumentException("주문이 없습니다: " + ordNo);
        }
        ord.cancel();
        repository.save(ord);
    }
}
